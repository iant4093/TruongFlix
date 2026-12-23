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
    if item.imdbRating <> invalid and item.imdbRating > 0 then text += "   ·   IMDb " + item.imdbRating.toStr()
    if item.kind = "tv" and item.seasonCount <> invalid and item.seasonCount > 0
        if item.seasonCount = 1 then text += "   ·   1 season" else text += "   ·   " + item.seasonCount.toStr() + " seasons"
    end if
    if item.watched = true then text += "   ·   Watched"
    if item.hint <> invalid and item.hint <> "" then text += "   ·   " + item.hint
    return text
end function

function baseTitles() as object
    if m.activeTab < 3 and m.sectionOrder <> invalid and m.filtered = invalid
        items = []
        for each id in m.sectionOrder
            if inLibrarySection(m.titleMap[id],sectionName()) then items.push(m.titleMap[id])
        end for
        return items
    end if
    if m.activeTab = 0 then return m.library.all
    if m.activeTab = 3
        if m.shelf = "" then return m.library.all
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

sub setupLibraryTabs()
    m.discovery = m.profile.maturity = "all" and m.profile.catalogConfigured = true
    m.top.findNode("discoverTab").visible = m.discovery
    m.top.findNode("musicTab").visible = m.profile.musicAvailable = true
    positions = [71,210,333,495,630,806,932,1110,1223,1370]
    if m.discovery then positions = [71,174,291,434,553,716,824,984,1088,1237]
    for i = 0 to m.tabs.getChildCount()-1
        tabNode = m.tabs.getChild(i)
        tabNode.translation = [positions[i],77]
        tabNode.width = positions[i+1]-positions[i]
    end for
end sub

sub showLibrary()
    m.stage = "library"
    m.top.findNode("update").visible = false
    m.details.visible = false
    m.list.visible = false
    m.heading.visible = false
    setupLibraryTabs()
    configureSection()
    m.tabs.visible = true
    m.underline.visible = true
    m.homeView.visible = m.activeTab < 3 and m.useShelves and m.filtered = invalid and m.homeRows.count() > 0
    m.grid.visible = not m.homeView.visible
    m.titles = filteredTitles()
    if m.index >= m.titles.count() then m.index = 0
    if (m.activeTab = 3 or m.activeTab = 4) and m.shelf <> "" then m.viewer.text = m.shelf else m.viewer.text = m.profile.name
    if m.homeView.visible then focusTabs(false) else showPage()
end sub

' Bound the number of SceneGraph nodes in memory even for a large library.
sub setupGrid(layout as dynamic, density as dynamic)
    w = 152
    h = 222
    cols = 7
    visibleRows = 2
    if density = "Small"
        w = 102
        h = 144
        cols = 10
        visibleRows = 3
    else if density = "Large"
        w = 218
        h = 310
        cols = 5
        visibleRows = 1
    end if
    if layout = "List"
        cols = 1
        visibleRows = 5
        w = 1134
        h = 80
        if density = "Small"
            visibleRows = 6
            h = 64
        else if density = "Large"
            visibleRows = 4
            h = 104
        end if
    else if layout = "Landscape"
        cols = 4
        w = 276
        h = 155
        visibleRows = 2
        if density = "Small"
            cols = 5
            w = 218
            h = 124
            visibleRows = 3
        else if density = "Large"
            cols = 3
            w = 372
            h = 214
            visibleRows = 2
        end if
    end if
    m.columns = cols
    m.tileWidth = w
    m.tileHeight = h
    space = 470 - (visibleRows * h + (visibleRows-1)*14)
    m.grid.translation = [68,161+int(space/2)]
    m.grid.numColumns = cols
    m.grid.numRows = visibleRows
    m.grid.itemSize = [w,h]
end sub

sub showPage()
    setupGrid(m.library.layout,m.library.density)
    m.page = int(m.index / 84) * 84
    content = createObject("roSGNode", "ContentNode")
    for i = m.page to m.page + 83
        if i >= m.titles.count() then exit for
        item = m.titles[i]
        node = content.createChild("ContentNode")
        node.title = item.title
        node.shortDescriptionLine1 = kindOfTitle(item)
        node.hdPosterUrl = artwork(item)
        if m.library.layout = "Landscape" and picture(item.backdrop) <> "" then node.hdPosterUrl = picture(item.backdrop)
        if m.library.layout = "List" then node.shortDescriptionLine1 = caption(item)
        ratio = item.progress
        if ratio = invalid or ratio < 0 or ratio > 1 then ratio = 0
        node.addFields({progressWidth: int((m.tileWidth-8) * ratio), tileWidth:m.tileWidth, tileHeight:m.tileHeight, listed:item.myList = true})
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
        if m.homeView.visible then m.top.setFocus(true) else m.grid.setFocus(true)
    end if
    for i = 0 to m.tabs.getChildCount() - 1
        node = m.tabs.getChild(i)
        node.color = "0xaaaaaaff"
        if i = m.tab
            node.color = "0xffffffff"
            m.underline.translation = [node.translation[0], 119]
            m.underline.width = node.width - 30
        end if
    end for
    if active then m.underline.color = "0xffffffff" else m.underline.color = "0xe50914ff"
    highlight()
end sub

sub highlight()
    if m.stage = "menuGrid"
        menuHighlight()
        return
    end if
    if m.stage <> "library" or m.task <> invalid then return
    if m.homeView.visible
        paintHome()
        return
    end if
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
    if m.stage = "menuGrid"
        chooseMenu(m.menuOffset + m.grid.itemSelected)
    else
        selectTitle(m.page + m.grid.itemSelected)
    end if
end sub

sub selectTitle(index as integer, quickPlay = false as boolean)
    if index < 0 or index >= m.titles.count() then return
    m.index = index
    item = m.titles[index]
    if item.episodeRef <> invalid
        playItem({type: "episode", id: item.episodeRef, label: item.title})
    else
        m.quickPlay = quickPlay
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
        if m.grid.visible and not m.inTabs and m.grid.itemFocused >= 0 then m.index = m.page + m.grid.itemFocused
        libraryTools()
    else if m.inTabs
        if key = "left" or key = "right"
            if key = "left" and m.tab > 0 then m.tab -= 1
            lastTab = m.tabs.getChildCount() - 1
            if not m.discovery then lastTab -= 1
            if not m.discovery and m.profile.musicAvailable <> true then lastTab -= 1
            if key = "right" and m.tab < lastTab then m.tab += 1
            if m.tab = 7 and m.profile.musicAvailable <> true
                if key = "right" then m.tab = 8 else m.tab = 6
            end if
            focusTabs(true)
        else if key = "down" or key = "back"
            if m.titles.count() = 0 then return false
            focusTabs(false)
        else if key = "OK"
            if m.tab = 4
                request("shelves/collections", invalid, m.query)
            else if m.tab = 5
                keyboard("Search your library", "search")
            else if m.tab = 8
                openMenus({view:"catalog.home"})
            else if m.tab = 7
                request("music/library", invalid, m.query)
            else if m.tab = 6
                m.mode = "Anything"
                m.seen = []
                fetchBrowse(true)
            else
                resetBrowse()
                m.activeTab = m.tab
                m.shelf = ""
                m.index = 0
                showLibrary()
            end if
        else
            return false
        end if
    else if m.homeView.visible
        return homeKey(key)
    else if key = "up" and m.grid.itemFocused < m.columns
        focusTabs(true)
    else if (key = "fastforward" or key = "down") and m.page + 84 < m.titles.count()
        m.index = m.page + 84
        showPage()
    else if key = "rewind" and m.page > 0
        m.index = m.page - 84
        showPage()
    else if key = "play"
        selectTitle(m.page + m.grid.itemFocused, true)
    else
        return false
    end if
    return true
end function
