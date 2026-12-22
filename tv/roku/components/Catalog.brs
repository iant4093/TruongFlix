function artwork(item as object) as string
    uri = item.poster
    if uri = invalid or uri = "" then uri = item.backdrop
    if uri = invalid or uri = "" then return ""
    if left(uri, 1) = "/" then return m.host + uri
    if left(uri, 8) = "https://" or left(uri, 7) = "http://" then return uri
    return ""
end function

function kindOfTitle(item as object) as string
    if item.kind = "tv" then return "TV show"
    return "Movie"
end function

function caption(item as object) as string
    text = kindOfTitle(item)
    if item.year <> invalid then text += "   ·   " + item.year.toStr()
    if item.certification <> invalid and item.certification <> "" then text += "   ·   " + item.certification
    if item.runtime <> invalid and item.runtime > 0 then text += "   ·   " + item.runtime.toStr() + " min"
    if item.watched = true then text += "   ·   Watched"
    if item.hint <> invalid and item.hint <> "" then text += "   ·   " + item.hint
    return text
end function

function baseTitles() as object
    if m.activeTab = 0 then return m.library.all
    if m.activeTab = 3
        for each shelf in m.library.rows
            if shelf.title = m.shelf then return shelf.items
        end for
        m.tab = 0
        m.activeTab = 0
        return m.library.all
    end if
    results = []
    if m.activeTab = 4 and m.collections <> invalid and m.collectionIndex < m.collections.groups.count()
        available = {}
        for each item in m.library.all
            available[item.key] = item
        end for
        for each clip in m.collections.clips
            available[clip.key] = clip
        end for
        for each id in m.collections.groups[m.collectionIndex].keys
            if available.doesExist(id) then results.push(available[id])
        end for
        return results
    end if
    term = lcase(m.search)
    for each item in m.library.all
        if (m.activeTab = 1 and item.kind = "movie") or (m.activeTab = 2 and item.kind = "tv")
            results.push(item)
        else if m.activeTab = 5 and instr(1, lcase(item.title), term) > 0
            results.push(item)
        end if
    end for
    return results
end function

sub showLibrary()
    m.stage = "library"
    m.top.findNode("update").visible = false
    m.details.visible = false
    m.list.visible = false
    m.heading.visible = false
    m.top.findNode("musicTab").visible = m.profile.musicAvailable = true
    m.tabs.visible = true
    m.underline.visible = true
    m.grid.visible = true
    m.titles = filteredTitles()
    if m.index >= m.titles.count() then m.index = 0
    if m.activeTab = 3 or m.activeTab = 4 then m.viewer.text = m.shelf else m.viewer.text = m.profile.name
    showPage()
end sub

' Bound the number of SceneGraph nodes in memory even for a large library.
sub showPage()
    m.page = int(m.index / 84) * 84
    content = createObject("roSGNode", "ContentNode")
    for i = m.page to m.page + 83
        if i >= m.titles.count() then exit for
        item = m.titles[i]
        node = content.createChild("ContentNode")
        node.title = item.title
        node.shortDescriptionLine1 = kindOfTitle(item)
        node.hdPosterUrl = artwork(item)
        ratio = item.progress
        if ratio = invalid or ratio < 0 or ratio > 1 then ratio = 0
        node.addFields({progressWidth: int(144 * ratio)})
    end for
    m.grid.content = content
    if m.titles.count() > 0 then m.grid.jumpToItem = m.index - m.page
    focusTabs(m.titles.count() = 0)
end sub

sub focusTabs(active as boolean)
    m.inTabs = active
    if active
        m.top.setFocus(true)
    else
        m.tab = m.activeTab
        m.grid.setFocus(true)
    end if
    for i = 0 to m.tabs.getChildCount() - 1
        node = m.tabs.getChild(i)
        node.color = "0xaaaaaaff"
        if i = m.tab
            node.color = "0xffffffff"
            m.underline.translation = [node.translation[0], 137]
            m.underline.width = node.width - 30
        end if
    end for
    if active then m.underline.color = "0xffffffff" else m.underline.color = "0xe50914ff"
    highlight()
end sub

sub highlight()
    if m.stage <> "library" or m.task <> invalid then return
    total = m.titles.count()
    if total = 0
        m.status.text = "No titles found. Choose another section or search again."
    else if m.inTabs
        m.status.text = "OK to select     ·     Down for posters     ·     Back for profiles"
    else
        i = m.page + m.grid.itemFocused
        if i < 0 or i >= total then return
        item = m.titles[i]
        countText = (i + 1).toStr() + " / " + total.toStr()
        if m.filtered <> invalid then countText += "    ·    Filtered"
        if total <= 84 then countText += "    ·    * Options"
        if total > 84 then countText += "    ·    Rewind / Fast Forward for pages"
        m.status.text = countText + "       " + item.title + "     ·     " + caption(item)
    end if
end sub

sub openTitle()
    if m.task <> invalid or m.grid.itemSelected < 0 then return
    selectTitle(m.page + m.grid.itemSelected)
end sub

sub selectTitle(index as integer)
    if index < 0 or index >= m.titles.count() then return
    m.index = index
    item = m.titles[index]
    if item.episodeRef <> invalid
        playItem({type: "episode", id: item.episodeRef, label: item.title})
    else
        request("title", invalid, m.query + "&item=" + item.key)
    end if
end sub

sub openShelves(collections = false as boolean)
    items = m.library.rows
    heading = "Shelves"
    if collections
        items = m.collections.groups
        heading = "Collections"
    end if
    if items.count() = 0
        m.status.text = "No " + lcase(heading) + " available."
        return
    end if
    labels = []
    for each shelf in items
        labels.push(shelf.title)
    end for
    m.status.text = ""
    rows(heading, labels, lcase(heading))
end sub

function libraryKey(key as string) as boolean
    if key = "options"
        if not m.inTabs and m.grid.itemFocused >= 0 then m.index = m.page + m.grid.itemFocused
        libraryTools()
    else if m.inTabs
        if key = "left" or key = "right"
            if key = "left" and m.tab > 0 then m.tab -= 1
            lastTab = m.tabs.getChildCount() - 1
            if m.profile.musicAvailable <> true then lastTab -= 1
            if key = "right" and m.tab < lastTab then m.tab += 1
            focusTabs(true)
        else if key = "down" or key = "back"
            if m.titles.count() = 0 then return false
            focusTabs(false)
        else if key = "OK"
            if m.tab = 3
                openShelves()
            else if m.tab = 4
                request("shelves/collections", invalid, m.query)
            else if m.tab = 5
                keyboard("Search your library", "search")
            else if m.tab = 7
                request("music/library", invalid, m.query)
            else if m.tab = 6
                m.mode = "Anything"
                m.seen = []
                fetchBrowse(true)
            else
                resetBrowse()
                m.activeTab = m.tab
                m.index = 0
                showLibrary()
            end if
        else
            return false
        end if
    else if key = "up" and m.grid.itemFocused < 7
        focusTabs(true)
    else if (key = "fastforward" or key = "down") and m.page + 84 < m.titles.count()
        m.index = m.page + 84
        showPage()
    else if key = "rewind" and m.page > 0
        m.index = m.page - 84
        showPage()
    else if key = "play"
        selectTitle(m.page + m.grid.itemFocused)
    else
        return false
    end if
    return true
end function

sub showTitle()
    item = m.detail.item
    m.top.findNode("artwork").uri = artwork(item)
    m.top.findNode("fallback").text = item.title
    m.top.findNode("meta").text = caption(item)
    m.top.findNode("summary").text = item.overview
    labels = []
    m.actions = []
    play = m.detail.play
    if play <> invalid
        label = "Play"
        if play.resume > 0 then label = "Resume"
        if play.type = "episode" then label += "    " + play.label
        labels.push(label)
        m.actions.push({kind: "play", target: play, startAt: play.resume})
        if play.resume > 0
            labels.push("Play from beginning")
            m.actions.push({kind: "play", target: play, startAt: 0})
        end if
    end if
    if item.myList <> invalid
        if item.myList then labels.push("Remove from My List") else labels.push("Add to My List")
        m.actions.push({kind: "list"})
    end if
    if m.profile.generation <> invalid and play <> invalid and item.kind = "movie"
        if item.watched then labels.push("Mark as unwatched") else labels.push("Mark as watched")
        m.actions.push({kind: "watched"})
    end if
    for each ep in m.detail.episodes
        label = "S" + ep.season.toStr() + " E" + ep.episode.toStr() + "     " + ep.title
        if ep.watched then label += "   ·   Watched"
        labels.push(label)
        m.actions.push({kind: "play", target: {type: "episode", id: ep.id, label: ep.title}})
    end for
    if labels.count() = 0
        m.status.text = "No playable file available."
        return
    end if
    rows(item.title, labels, "title")
    m.status.text = "During playback, press Down for options."
end sub
